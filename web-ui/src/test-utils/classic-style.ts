import { initializeClassicStyle } from "@/theme/classic-style";
import type { DesktopAppearanceBridge } from "../../../src/shared/desktop-appearance-contract";

export function installTestClassicStyle(initial = true) {
	let classic = initial;
	let update: ((classic: boolean) => void) | undefined;
	const previous = Object.getOwnPropertyDescriptor(window, "quarterdeckDesktopAppearance");
	const bridge: DesktopAppearanceBridge = {
		getClassicStyle: () => classic,
		onClassicStyleChanged: (listener) => {
			update = listener;
			return () => {
				update = undefined;
			};
		},
	};
	Object.defineProperty(window, "quarterdeckDesktopAppearance", { configurable: true, value: bridge });
	const unsubscribe = initializeClassicStyle();
	const set = (next: boolean) => {
		classic = next;
		update?.(next);
	};
	return {
		set,
		dispose: () => {
			unsubscribe?.();
			if (previous) Object.defineProperty(window, "quarterdeckDesktopAppearance", previous);
			else Reflect.deleteProperty(window, "quarterdeckDesktopAppearance");
			initializeClassicStyle()?.();
		},
	};
}
