import { useSyncExternalStore } from "react";
import { getOptionalLocalStorage } from "@/storage/local-storage-store";

export const CARD_LIST_DISPLAY_STORAGE_KEY = "quarterdeck.card-list-display";

export type ProjectActivityPlacement = "beside" | "below";

interface CardListDisplay {
	readonly showLinesChanged: boolean;
	readonly showAgent: boolean;
	readonly showStatusIcons: boolean;
	readonly showNewResultNotifications: boolean;
	readonly tintCardsByTask: boolean;
	readonly recessedCardText: boolean;
	readonly wrapLongTitles: boolean;
	readonly showProjectLocation: boolean;
	readonly codeFontForNames: boolean;
	readonly showDiagnosticsButton: boolean;
	readonly showUsageButton: boolean;
	readonly projectActivityPlacement: ProjectActivityPlacement;
}

const DEFAULT_DISPLAY: CardListDisplay = {
	showLinesChanged: true,
	showAgent: false,
	showStatusIcons: true,
	showNewResultNotifications: true,
	tintCardsByTask: true,
	recessedCardText: false,
	wrapLongTitles: true,
	showProjectLocation: false,
	codeFontForNames: true,
	showDiagnosticsButton: true,
	showUsageButton: true,
	projectActivityPlacement: "beside",
};
let currentDisplay: CardListDisplay | undefined;
const listeners = new Set<() => void>();

function readStoredDisplay(storage: Storage): CardListDisplay {
	const raw = storage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY);
	if (raw === null) return DEFAULT_DISPLAY;
	try {
		const value: Partial<CardListDisplay> | null = JSON.parse(raw);
		return {
			showLinesChanged: value?.showLinesChanged !== false,
			showAgent: value?.showAgent === true,
			showStatusIcons: value?.showStatusIcons !== false,
			showNewResultNotifications: value?.showNewResultNotifications !== false,
			tintCardsByTask: value?.tintCardsByTask !== false,
			recessedCardText: value?.recessedCardText === true,
			wrapLongTitles: value?.wrapLongTitles !== false,
			showProjectLocation: value?.showProjectLocation === true,
			codeFontForNames: value?.codeFontForNames !== false,
			showDiagnosticsButton: value?.showDiagnosticsButton !== false,
			showUsageButton: value?.showUsageButton !== false,
			projectActivityPlacement: value?.projectActivityPlacement === "below" ? "below" : "beside",
		};
	} catch {
		return DEFAULT_DISPLAY;
	}
}

function applyDisplay(display: CardListDisplay): void {
	if (
		currentDisplay?.showLinesChanged === display.showLinesChanged &&
		currentDisplay.showAgent === display.showAgent &&
		currentDisplay.showStatusIcons === display.showStatusIcons &&
		currentDisplay.showNewResultNotifications === display.showNewResultNotifications &&
		currentDisplay.tintCardsByTask === display.tintCardsByTask &&
		currentDisplay.recessedCardText === display.recessedCardText &&
		currentDisplay.wrapLongTitles === display.wrapLongTitles &&
		currentDisplay.showProjectLocation === display.showProjectLocation &&
		currentDisplay.codeFontForNames === display.codeFontForNames &&
		currentDisplay.showDiagnosticsButton === display.showDiagnosticsButton &&
		currentDisplay.showUsageButton === display.showUsageButton &&
		currentDisplay.projectActivityPlacement === display.projectActivityPlacement
	)
		return;
	currentDisplay = display;
	for (const listener of listeners) listener();
}

function tryReadStoredDisplay(storage = getOptionalLocalStorage()): CardListDisplay | undefined {
	try {
		if (storage) return readStoredDisplay(storage);
	} catch {
		// Keep the applied preferences if the renderer can no longer read storage.
	}
}

function refreshDisplay(storage?: Storage): void {
	const display = tryReadStoredDisplay(storage);
	if (display) applyDisplay(display);
}

function onStorage(event: StorageEvent): void {
	if (event.key !== CARD_LIST_DISPLAY_STORAGE_KEY && event.key !== null) return;
	const storage = getOptionalLocalStorage();
	if (storage && event.storageArea === storage) refreshDisplay(storage);
}

function subscribe(listener: () => void): () => void {
	if (listeners.size === 0) {
		window.addEventListener("storage", onStorage);
		// Catch up if another window changed preferences while no cards were mounted.
		refreshDisplay();
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) window.removeEventListener("storage", onStorage);
	};
}

function getSnapshot(): CardListDisplay {
	currentDisplay ??= tryReadStoredDisplay() ?? DEFAULT_DISPLAY;
	return currentDisplay;
}

export function useCardListDisplay(): CardListDisplay {
	return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_DISPLAY);
}

export function setCardListDisplay<K extends keyof CardListDisplay>(option: K, value: CardListDisplay[K]): boolean {
	const storage = getOptionalLocalStorage();
	if (!storage) return false;
	let next: CardListDisplay;
	try {
		// Merge with the latest saved values, even if a storage event is still queued.
		next = { ...readStoredDisplay(storage), [option]: value };
		storage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, JSON.stringify(next));
	} catch {
		return false;
	}
	applyDisplay(next);
	return true;
}
