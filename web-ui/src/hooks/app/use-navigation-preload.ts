import { type FocusEventHandler, useLayoutEffect, useRef } from "react";

// Ignore pointer flyovers and quick Tab traversal. Activation never waits for this hint.
const PRELOAD_DELAY_MS = 100;

export function isNavigationScopeSettled({
	isRuntimeDisconnected,
	isProjectSwitching,
}: {
	isRuntimeDisconnected: boolean;
	isProjectSwitching: boolean;
}): boolean {
	return !isRuntimeDisconnected && !isProjectSwitching;
}

export interface NavigationPreloadHandlers {
	onMouseEnter: () => void;
	onMouseLeave: () => void;
	onFocus?: FocusEventHandler<HTMLElement>;
	onBlur?: FocusEventHandler<HTMLElement>;
}

export interface NavigationPreload {
	id: string;
	request?: (id: string) => void;
	/** Remote work remains mouse-only; local renderer preparation can include keyboard focus. */
	includeFocus?: boolean;
	/** Invalidate a pending hint if an ID is reused for a new task or session. */
	generation?: string;
}

/** One hint per continuous hover/focus-within, even when moving among a card's controls. */
export function useNavigationPreload(preload?: NavigationPreload): NavigationPreloadHandlers {
	const { id, request, generation, includeFocus = true } = preload ?? {};
	const intent = useRef({ hovered: false, focused: false, timer: null as number | null });
	// Never redirect a pending timer to a replacement task or to a newly active project.
	useLayoutEffect(() => {
		const state = intent.current;
		return () => {
			if (state.timer !== null) window.clearTimeout(state.timer);
			state.timer = null;
			state.hovered = false;
			state.focused = false;
		};
	}, [id, generation, includeFocus, request]);

	function update(source: "hovered" | "focused", active: boolean) {
		if (!id || !request) return;
		const state = intent.current;
		const wasActive = state.hovered || state.focused;
		state[source] = active;
		if (!wasActive && active) {
			state.timer = window.setTimeout(() => {
				state.timer = null;
				request(id);
			}, PRELOAD_DELAY_MS);
		} else if (!state.hovered && !state.focused && state.timer !== null) {
			window.clearTimeout(state.timer);
			state.timer = null;
		}
	}

	return {
		onMouseEnter: () => update("hovered", true),
		onMouseLeave: () => update("hovered", false),
		onFocus: includeFocus
			? (event) => {
					if (event.currentTarget.contains(event.target)) update("focused", true);
				}
			: undefined,
		onBlur: includeFocus
			? (event) => {
					if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
					update("focused", false);
				}
			: undefined,
	};
}
