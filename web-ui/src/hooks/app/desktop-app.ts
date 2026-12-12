import { deriveTaskIndicatorState } from "@runtime-contract";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import type {
	DesktopAppCommand,
	DesktopFrontendStatus,
	DesktopNotificationNavigation,
	DesktopQuitPreflightResponse,
} from "../../../../src/shared/desktop-bridge-contract";
import {
	desktopAppCommandSchema,
	desktopNotificationTargetSchema,
	desktopQuitPreflightRequestSchema,
} from "../../../../src/shared/desktop-bridge-contract";

export interface DesktopAppHandlers {
	settings: () => void;
	diagnostics: () => void;
	newTask: () => void;
	openProject: () => void;
	navigate: (view: MainViewId) => void;
	openAllTasks: () => void;
	nextWaitingAgent: () => void;
	fileFinder: () => void;
	textSearch: () => void;
	toggleShell: () => void;
}

export interface AppCommandContext {
	runtimeConnected: boolean;
	projectActionsEnabled: boolean;
	selectedTask: boolean;
	onboarding: boolean;
	frozen?: boolean;
}

/** Shared availability for native menus and renderer shortcuts. Local app panels remain reachable offline. */
export function deriveAppCommandAvailability(context: AppCommandContext): DesktopAppCommand["command"][] {
	if (context.frozen) return [];
	const commands: DesktopAppCommand["command"][] = ["settings", "diagnostics"];
	if (!context.runtimeConnected || context.onboarding) return commands;
	commands.push("open-project", "inbox", "next-waiting-agent");
	if (!context.projectActionsEnabled) return commands;
	commands.push("home", "files", "git", "new-task", "file-finder", "text-search", "toggle-shell");
	if (context.selectedTask) commands.push("terminal");
	return commands;
}

/** Native menu intents use the same action owners as ordinary UI gestures. */
export function dispatchDesktopAppCommand(
	event: unknown,
	generation: string,
	handlers: DesktopAppHandlers,
	commands: readonly DesktopAppCommand["command"][],
): boolean {
	const parsed = desktopAppCommandSchema.safeParse(event);
	if (!parsed.success || parsed.data.runtimeGeneration !== generation) return false;
	const command = parsed.data.command;
	if (!commands.includes(command)) return false;
	if (command === "settings") handlers.settings();
	else if (command === "diagnostics") handlers.diagnostics();
	else if (command === "open-project") handlers.openProject();
	else if (command === "new-task") handlers.newTask();
	else if (command === "file-finder") handlers.fileFinder();
	else if (command === "text-search") handlers.textSearch();
	else if (command === "toggle-shell") handlers.toggleShell();
	else if (command === "inbox") handlers.openAllTasks();
	else if (command === "next-waiting-agent") handlers.nextWaitingAgent();
	else handlers.navigate(command === "home" ? "board" : command);
	return true;
}

/** Validate the native envelope before passing its navigation intent to the shell. */
export function parseDesktopNotificationTarget(
	event: unknown,
	generation: string,
): DesktopNotificationNavigation | null {
	const parsed = desktopNotificationTargetSchema.safeParse(event);
	if (!parsed.success || parsed.data.runtimeGeneration !== generation) return null;
	if ("work" in parsed.data) return { work: parsed.data.work };
	const { projectId, taskId } = parsed.data;
	return { projectId, taskId };
}

export function deriveDesktopFrontendStatus(
	notificationProjects: RuntimeProjectNotificationStateMap,
	dirtyEditorCount: number,
	runtimeConnected: boolean,
): DesktopFrontendStatus {
	let activeSessionCount = 0;
	let needsInputSessionCount = 0;
	for (const project of Object.values(notificationProjects)) {
		for (const summary of Object.values(project.sessions)) {
			if (summary.pid !== null) activeSessionCount++;
			if (deriveTaskIndicatorState(summary).needsInput) needsInputSessionCount++;
		}
	}
	return { dirtyEditorCount, activeSessionCount, needsInputSessionCount, runtimeConnected };
}

/** Stale requests cannot clear a native preflight, and dirty or disconnected UI always vetoes. */
export function resolveDesktopQuitPreflight(
	request: unknown,
	generation: string,
	status: DesktopFrontendStatus,
	recoveryReady = true,
): DesktopQuitPreflightResponse | null {
	const parsed = desktopQuitPreflightRequestSchema.safeParse(request);
	if (!parsed.success || parsed.data.runtimeGeneration !== generation) return null;
	return {
		requestId: parsed.data.requestId,
		runtimeGeneration: generation,
		decision:
			recoveryReady && status.dirtyEditorCount === 0 && (parsed.data.reason !== "update" || status.runtimeConnected)
				? "ready"
				: "blocked",
		status,
	};
}
