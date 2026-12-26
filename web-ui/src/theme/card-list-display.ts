import { useMemo, useSyncExternalStore } from "react";
import { getOptionalLocalStorage } from "@/storage/local-storage-store";
import { useClassicStyle } from "@/theme/classic-style";

export const CARD_LIST_DISPLAY_STORAGE_KEY = "quarterdeck.card-list-display";

export type ProjectActivityPlacement = "beside" | "below";

export const TASK_CARD_STYLES = ["standard", "wash", "cast", "dock"] as const;
export type TaskCardStyle = (typeof TASK_CARD_STYLES)[number];

export const SIDEBAR_CARD_STYLES = ["corner-cap", "inset-pair", "vertical-shelf", "horizontal-shelf"] as const;
export type SidebarCardStyle = (typeof SIDEBAR_CARD_STYLES)[number];

export function normalizeSidebarCardStyle(value: unknown): SidebarCardStyle {
	return SIDEBAR_CARD_STYLES.find((style) => style === value) ?? SIDEBAR_CARD_STYLES[0];
}

export function normalizeTaskCardStyle(value: unknown): TaskCardStyle {
	return TASK_CARD_STYLES.find((style) => style === value) ?? "wash";
}

interface CardListDisplay {
	readonly taskCardStyle: TaskCardStyle;
	readonly sidebarCardStyle: SidebarCardStyle;
	readonly showLineCounts: boolean;
	readonly showAgent: boolean;
	readonly showStatusIcons: boolean;
	readonly showNewResultNotifications: boolean;
	readonly keepSeenTaskReviewIcon: boolean;
	readonly keepSeenProjectReviewIcon: boolean;
	readonly tintCardsByTask: boolean;
	readonly tintSidebarCards: boolean;
	readonly recessedCardText: boolean;
	readonly twoLineTitles: boolean;
	readonly showProjectLocation: boolean;
	readonly codeFontForNames: boolean;
	readonly showNavigationLabels: boolean;
	readonly showDiagnosticsButton: boolean;
	readonly showUsageButton: boolean;
	readonly projectActivityPlacement: ProjectActivityPlacement;
}

// Unset values use the current style's defaults. Store explicit choices, including false.
type StyleDefaultOption = "showLineCounts" | "showAgent" | "recessedCardText" | "showProjectLocation";
type StoredDisplay = Omit<CardListDisplay, StyleDefaultOption> & Partial<Pick<CardListDisplay, StyleDefaultOption>>;

const DEFAULT_DISPLAY: StoredDisplay = {
	taskCardStyle: "wash",
	sidebarCardStyle: SIDEBAR_CARD_STYLES[0],
	showStatusIcons: true,
	showNewResultNotifications: true,
	keepSeenTaskReviewIcon: false,
	keepSeenProjectReviewIcon: true,
	tintCardsByTask: true,
	tintSidebarCards: true,
	twoLineTitles: false,
	codeFontForNames: true,
	showNavigationLabels: true,
	showDiagnosticsButton: true,
	showUsageButton: true,
	projectActivityPlacement: "beside",
};
let currentDisplay: StoredDisplay | undefined;
const listeners = new Set<() => void>();

function optionalBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function readStoredDisplay(storage: Storage): StoredDisplay {
	const raw = storage.getItem(CARD_LIST_DISPLAY_STORAGE_KEY);
	if (raw === null) return DEFAULT_DISPLAY;
	try {
		const value: (Partial<CardListDisplay> & { keepSeenReviewIcon?: unknown }) | null = JSON.parse(raw);
		return {
			taskCardStyle: normalizeTaskCardStyle(value?.taskCardStyle),
			sidebarCardStyle: normalizeSidebarCardStyle(value?.sidebarCardStyle),
			// The legacy showLinesChanged field included a default-on value, not a user opt-in.
			showLineCounts: optionalBoolean(value?.showLineCounts),
			showAgent: optionalBoolean(value?.showAgent),
			showStatusIcons: value?.showStatusIcons !== false,
			showNewResultNotifications: value?.showNewResultNotifications !== false,
			// The old default-on value was saved even when users changed unrelated settings.
			keepSeenTaskReviewIcon: value?.keepSeenTaskReviewIcon === true,
			keepSeenProjectReviewIcon:
				optionalBoolean(value?.keepSeenProjectReviewIcon) ?? optionalBoolean(value?.keepSeenReviewIcon) ?? true,
			tintCardsByTask: value?.tintCardsByTask !== false,
			tintSidebarCards: value?.tintSidebarCards !== false,
			recessedCardText: optionalBoolean(value?.recessedCardText),
			// Replaces the default-on wrapLongTitles field; one-line titles keep sidebar cards uniform.
			twoLineTitles: value?.twoLineTitles === true,
			showProjectLocation: optionalBoolean(value?.showProjectLocation),
			codeFontForNames: value?.codeFontForNames !== false,
			showNavigationLabels: value?.showNavigationLabels !== false,
			showDiagnosticsButton: value?.showDiagnosticsButton !== false,
			showUsageButton: value?.showUsageButton !== false,
			projectActivityPlacement: value?.projectActivityPlacement === "below" ? "below" : "beside",
		};
	} catch {
		return DEFAULT_DISPLAY;
	}
}

function applyDisplay(display: StoredDisplay): void {
	if (
		currentDisplay &&
		currentDisplay.taskCardStyle === display.taskCardStyle &&
		currentDisplay.sidebarCardStyle === display.sidebarCardStyle &&
		currentDisplay.showLineCounts === display.showLineCounts &&
		currentDisplay.showAgent === display.showAgent &&
		currentDisplay.showStatusIcons === display.showStatusIcons &&
		currentDisplay.showNewResultNotifications === display.showNewResultNotifications &&
		currentDisplay.keepSeenTaskReviewIcon === display.keepSeenTaskReviewIcon &&
		currentDisplay.keepSeenProjectReviewIcon === display.keepSeenProjectReviewIcon &&
		currentDisplay.tintCardsByTask === display.tintCardsByTask &&
		currentDisplay.tintSidebarCards === display.tintSidebarCards &&
		currentDisplay.recessedCardText === display.recessedCardText &&
		currentDisplay.twoLineTitles === display.twoLineTitles &&
		currentDisplay.showProjectLocation === display.showProjectLocation &&
		currentDisplay.codeFontForNames === display.codeFontForNames &&
		currentDisplay.showNavigationLabels === display.showNavigationLabels &&
		currentDisplay.showDiagnosticsButton === display.showDiagnosticsButton &&
		currentDisplay.showUsageButton === display.showUsageButton &&
		currentDisplay.projectActivityPlacement === display.projectActivityPlacement
	)
		return;
	currentDisplay = display;
	for (const listener of listeners) listener();
}

function tryReadStoredDisplay(storage = getOptionalLocalStorage()): StoredDisplay | undefined {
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

function getSnapshot(): StoredDisplay {
	currentDisplay ??= tryReadStoredDisplay() ?? DEFAULT_DISPLAY;
	return currentDisplay;
}

export function useCardListDisplay(): CardListDisplay {
	const classic = useClassicStyle();
	const display = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_DISPLAY);
	return useMemo(
		() => ({
			...display,
			showLineCounts: display.showLineCounts ?? false,
			showAgent: display.showAgent ?? classic,
			recessedCardText: display.recessedCardText ?? classic,
			showProjectLocation: display.showProjectLocation ?? classic,
		}),
		[display, classic],
	);
}

export function setCardListDisplay<K extends keyof CardListDisplay>(option: K, value: CardListDisplay[K]): boolean {
	const storage = getOptionalLocalStorage();
	if (!storage) return false;
	let next: StoredDisplay;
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
