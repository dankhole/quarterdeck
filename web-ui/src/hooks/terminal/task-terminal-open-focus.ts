import { useLayoutEffect, useSyncExternalStore } from "react";

type OpenFocusTarget = "shell" | "neither";

interface TaskTerminalOpenFocus {
	scope: string;
	target: OpenFocusTarget;
	cancel: AbortController;
}

// One renderer-local handoff from an explicit Open terminal command to the
// terminal surface that mounts after navigation. It is not a preference.
let pendingFocus: TaskTerminalOpenFocus | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function updateFocus(next: TaskTerminalOpenFocus | null): void {
	pendingFocus?.cancel.abort();
	pendingFocus = next;
	for (const listener of listeners) listener();
}

export function requestTaskTerminalOpenFocus(scope: string): void {
	const request: TaskTerminalOpenFocus = { scope, target: "shell", cancel: new AbortController() };
	const cancel = () => {
		// Withdrawing focus from the shell does not transfer it to the agent.
		if (pendingFocus === request) updateFocus({ ...request, target: "neither" });
	};
	if (typeof window !== "undefined") {
		const options = { capture: true, signal: request.cancel.signal };
		window.addEventListener("pointerdown", cancel, options);
		window.addEventListener("keydown", cancel, options);
		window.addEventListener("focusin", cancel, options);
		window.addEventListener("blur", cancel, options);
	}
	updateFocus(request);
}

export function useTaskTerminalOpenFocus(scope: string, dockOpen: boolean): OpenFocusTarget | null {
	const request = useSyncExternalStore(
		subscribe,
		() => pendingFocus,
		() => null,
	);
	useLayoutEffect(() => {
		// The committed viewer takes ownership of focus. Visiting a different
		// task also retires the handoff, rather than keeping it for a later visit.
		if (request && pendingFocus === request && (dockOpen || request.scope !== scope)) updateFocus(null);
	}, [dockOpen, request, scope]);
	return request?.scope === scope ? request.target : null;
}
