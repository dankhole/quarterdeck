import { useEffect } from "react";
import { useHotkeys } from "react-hotkeys-hook";

import type { CardSelection } from "@/types";
import { deriveAppCommandAvailability } from "./desktop-app";

interface UseAppHotkeysInput {
	selectedCard: CardSelection | null;
	canUseCreateTaskShortcut: boolean;
	canUseProjectActions?: boolean;
	currentProjectId: string | null;
	runtimeConnected?: boolean;
	onboarding?: boolean;
	handleOpenCreateTask: () => void;
	handleToggleFileFinder: () => void;
	handleToggleTextSearch: () => void;
}

export function useAppHotkeys({
	selectedCard,
	canUseCreateTaskShortcut,
	canUseProjectActions = true,
	currentProjectId,
	runtimeConnected = true,
	onboarding = false,
	handleOpenCreateTask,
	handleToggleFileFinder,
	handleToggleTextSearch,
}: UseAppHotkeysInput): void {
	// Electron menu accelerators deliver typed commands, independently of the focused input.
	// Keep a single owner even if a renderer key event also reaches React's hotkey listener.
	const nativeCommands = typeof window.quarterdeckDesktop?.onCommand === "function";
	const commands = deriveAppCommandAvailability({
		runtimeConnected,
		onboarding,
		projectActionsEnabled: canUseProjectActions && currentProjectId !== null,
		selectedTask: selectedCard !== null,
	});
	const projectCommandsEnabled = commands.includes("toggle-shell");
	const createTaskEnabled = commands.includes("new-task") && canUseCreateTaskShortcut;
	useEffect(() => {
		if (nativeCommands || !createTaskEnabled) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				event.isComposing ||
				!event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.shiftKey ||
				event.getModifierState("AltGraph") ||
				event.code !== "KeyC"
			)
				return;
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) handleOpenCreateTask();
		};
		// Capture before xterm encodes Alt+C as terminal input. Use code because Option+C produces ç on macOS.
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [nativeCommands, createTaskEnabled, handleOpenCreateTask]);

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
