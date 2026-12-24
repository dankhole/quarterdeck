import { useSyncExternalStore } from "react";
import { requestTaskTerminalOpenFocus } from "@/hooks/terminal/task-terminal-open-focus";
import { taskWorkspaceScopeKey } from "@/hooks/terminal/task-workspace-tabs";
import type { MainViewId } from "@/resize/use-card-detail-layout";

export interface GitTerminalPin {
	pinned: boolean;
	paneId: string;
	onToggle: () => void;
}

// The Git view owns pin state. Publish only the mounted control, so the sibling
// Top Bar can reveal it without duplicating that state or inspecting the DOM.
const mountedPins = new Map<string, GitTerminalPin>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function notify(): void {
	for (const listener of listeners) listener();
}

export function registerGitTerminalPin(scope: string, pin: GitTerminalPin): () => void {
	mountedPins.set(scope, pin);
	notify();
	return () => {
		if (mountedPins.get(scope) !== pin) return;
		mountedPins.delete(scope);
		notify();
	};
}

export function useGitTerminalPin(scope: string | null): GitTerminalPin | null {
	return useSyncExternalStore(
		subscribe,
		() => (scope ? (mountedPins.get(scope) ?? null) : null),
		() => null,
	);
}

export function resolveTaskTerminalControl({
	mainView,
	panelOpen,
	gitPin,
	openTerminalView,
	togglePanel,
}: {
	mainView: MainViewId;
	panelOpen: boolean;
	gitPin: GitTerminalPin | null;
	openTerminalView: () => void;
	togglePanel: () => void;
}): { visible: boolean; toggle: () => void } {
	const pin = mainView === "git" ? gitPin : null;
	const canDisplay = mainView === "terminal" || pin?.pinned === true;
	return {
		visible: canDisplay && panelOpen,
		toggle: () => {
			if (canDisplay && panelOpen) {
				togglePanel();
				return;
			}
			if (!canDisplay) {
				if (pin) pin.onToggle();
				else openTerminalView();
			}
			if (!panelOpen) togglePanel();
		},
	};
}

function taskPinScope(mainView: MainViewId, projectId: string | null, task: TaskTerminalTarget | null): string | null {
	return mainView === "git" && task && projectId ? taskWorkspaceScopeKey(projectId, task.id, task.createdAt) : null;
}

interface TaskTerminalTarget {
	id: string;
	createdAt: number;
}

interface TaskTerminalControlInput {
	mainView: MainViewId;
	projectId: string | null;
	task: TaskTerminalTarget | null;
	panelOpen: boolean;
	openTerminalView: () => void;
	togglePanel: () => void;
}

/**
 * The Top Bar's task-terminal toggle: reveal Git's pin in Git, otherwise the
 * Terminal view. Subscribes to the published pin so the button state stays live.
 * Only a sibling of the Git surface may use this; an ancestor would re-render the
 * surface that publishes the pin.
 */
export function useTaskTerminalControl({ mainView, projectId, task, ...rest }: TaskTerminalControlInput): {
	visible: boolean;
	toggle: () => void;
} {
	const gitPin = useGitTerminalPin(taskPinScope(mainView, projectId, task));
	return resolveTaskTerminalControl({
		mainView,
		gitPin,
		...rest,
		openTerminalView: withOpenFocus(projectId, task, rest.openTerminalView),
	});
}

/**
 * The same toggle for one-shot commands (the native Toggle Shell shortcut). Reads
 * the pin at call time instead of subscribing, so app-level callers never re-render
 * when the Git surface publishes its pin.
 */
export function toggleTaskTerminal({ mainView, projectId, task, ...rest }: TaskTerminalControlInput): void {
	const scope = taskPinScope(mainView, projectId, task);
	const gitPin = scope ? (mountedPins.get(scope) ?? null) : null;
	resolveTaskTerminalControl({
		mainView,
		gitPin,
		...rest,
		openTerminalView: withOpenFocus(projectId, task, rest.openTerminalView),
	}).toggle();
}

function withOpenFocus(
	projectId: string | null,
	task: TaskTerminalTarget | null,
	openTerminalView: () => void,
): () => void {
	return () => {
		if (projectId && task) requestTaskTerminalOpenFocus(taskWorkspaceScopeKey(projectId, task.id, task.createdAt));
		openTerminalView();
	};
}
