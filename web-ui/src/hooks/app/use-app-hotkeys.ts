import { useEffect } from "react";
import { useHotkeys } from "react-hotkeys-hook";

import type { CardSelection } from "@/types";
import { isMacPlatform } from "@/utils/platform";
import { deriveAppCommandAvailability } from "./desktop-app";

interface UseAppHotkeysInput {
	selectedCard: CardSelection | null;
	canUseCreateTaskShortcut: boolean;
	canUseProjectActions?: boolean;
	currentProjectId: string | null;
	runtimeConnected?: boolean;
	onboarding?: boolean;
	frozen?: boolean;
	handleOpenCreateTask: () => void;
	handleToggleFileFinder: () => void;
	handleToggleTextSearch: () => void;
	handleNextWaitingAgent: () => void;
}

export function useAppHotkeys({
	selectedCard,
	canUseCreateTaskShortcut,
	canUseProjectActions = true,
	currentProjectId,
	runtimeConnected = true,
	onboarding = false,
	frozen = false,
	handleOpenCreateTask,
	handleToggleFileFinder,
	handleToggleTextSearch,
	handleNextWaitingAgent,
}: UseAppHotkeysInput): void {
	// Electron menu accelerators deliver typed commands, independently of the focused input.
	// Keep a single owner even if a renderer key event also reaches React's hotkey listener.
	const nativeCommands = typeof window.quarterdeckDesktop?.onCommand === "function";
	const commands = deriveAppCommandAvailability({
		runtimeConnected,
		onboarding,
		frozen,
		projectActionsEnabled: canUseProjectActions && currentProjectId !== null,
		selectedTask: selectedCard !== null,
	});
	const projectCommandsEnabled = commands.includes("toggle-shell");
	const createTaskEnabled = commands.includes("new-task") && canUseCreateTaskShortcut;
	const nextWaitingEnabled = commands.includes("next-waiting-agent");
	useEffect(() => {
		if (nativeCommands || (!createTaskEnabled && !nextWaitingEnabled)) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.getModifierState("AltGraph")) return;
			const nextWaiting =
				nextWaitingEnabled &&
				event.code === "KeyJ" &&
				event.shiftKey &&
				!event.altKey &&
				(isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
			const createTask =
				createTaskEnabled &&
				event.code === "KeyC" &&
				event.altKey &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.shiftKey;
			if (!nextWaiting && !createTask) return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) {
				if (nextWaiting) handleNextWaitingAgent();
				else handleOpenCreateTask();
			}
		};
		// Capture before xterm encodes these keys. Use code because Option+C produces ç on macOS.
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [nativeCommands, createTaskEnabled, nextWaitingEnabled, handleOpenCreateTask, handleNextWaitingAgent]);

	useHotkeys(
		"mod+p",
		() => {
			if (!projectCommandsEnabled) return;
			handleToggleFileFinder();
		},
		{
			enabled: !nativeCommands,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			preventDefault: true,
		},
		[projectCommandsEnabled, currentProjectId, handleToggleFileFinder],
	);

	useHotkeys(
		"mod+shift+f",
		() => {
			if (!projectCommandsEnabled) return;
			handleToggleTextSearch();
		},
		{
			enabled: !nativeCommands,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			preventDefault: true,
		},
		[projectCommandsEnabled, currentProjectId, handleToggleTextSearch],
	);
}
