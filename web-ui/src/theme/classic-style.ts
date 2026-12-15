import { useSyncExternalStore } from "react";
import type { DesktopAppearanceBridge } from "../../../src/shared/desktop-appearance-contract";

declare global {
	interface Window {
		readonly quarterdeckDesktopAppearance?: DesktopAppearanceBridge;
	}
}

const listeners = new Set<() => void>();
let classicStyle = false;

function applyClassicStyle(next: boolean): void {
	if (next) document.documentElement.dataset.uiStyle = "classic";
	else delete document.documentElement.dataset.uiStyle;
	if (next === classicStyle) return;
	classicStyle = next;
	for (const listener of listeners) listener();
}

export function initializeClassicStyle(): (() => void) | undefined {
	const bridge = window.quarterdeckDesktopAppearance;
	applyClassicStyle(bridge?.getClassicStyle() ?? false);
	return bridge?.onClassicStyleChanged(applyClassicStyle);
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useClassicStyle(): boolean {
	return useSyncExternalStore(
		subscribe,
		() => classicStyle,
		() => false,
	);
}
