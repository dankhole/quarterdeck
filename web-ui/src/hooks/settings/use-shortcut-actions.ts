import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import { validateNewShortcut } from "@/hooks/settings/shortcut-actions";
import { saveRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeProjectShortcut } from "@/runtime/types";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { toErrorMessage } from "@/utils/to-error-message";

const TERMINAL_INTERRUPT_SEQUENCE = "\u0003";
const TERMINAL_PROMPT_WAIT_TIMEOUT_MS = 3000;

interface UseShortcutActionsInput {
	currentProjectId: string | null;
	selectedTaskId: string | null;
	selectedTaskCreatedAt: number | null;
	setMainView: (view: "terminal") => void;
	selectedShortcutLabel: string | null | undefined;
	shortcuts: RuntimeProjectShortcut[];
	refreshRuntimeProjectConfig: () => void;
	runTaskShortcut: (shortcutId: string) => Promise<void>;
	prepareTerminalForShortcut: () => Promise<{
		ok: boolean;
		targetTaskId?: string;
		targetSessionInstanceId?: string;
		message?: string;
		hadExistingSession?: boolean;
		isCurrent?: () => boolean;
	}>;
}

interface UseShortcutActionsResult {
	runningShortcutLabel: string | null;
	handleSelectShortcutLabel: (shortcutLabel: string) => void;
	handleRunShortcut: (shortcutLabel: string) => Promise<void>;
	handleCreateShortcut: (shortcut: RuntimeProjectShortcut) => Promise<{ ok: boolean; message?: string }>;
}

export function useShortcutActions({
	currentProjectId,
	selectedTaskId,
	selectedTaskCreatedAt,
	setMainView,
	selectedShortcutLabel,
	shortcuts,
	refreshRuntimeProjectConfig,
	runTaskShortcut,
	prepareTerminalForShortcut,
}: UseShortcutActionsInput): UseShortcutActionsResult {
	const [runningShortcutLabel, setRunningShortcutLabel] = useState<string | null>(null);
	const projectScope = useMemo(
		() => ({ projectId: currentProjectId, taskId: selectedTaskId, taskCreatedAt: selectedTaskCreatedAt }),
		[currentProjectId, selectedTaskId, selectedTaskCreatedAt],
	);
	const projectScopeRef = useRef<typeof projectScope | null>(projectScope);
	const activeRunRef = useRef<object | null>(null);
	useLayoutEffect(() => {
		projectScopeRef.current = projectScope;
		activeRunRef.current = null;
		setRunningShortcutLabel(null);
		return () => {
			projectScopeRef.current = null;
			activeRunRef.current = null;
		};
	}, [projectScope]);

	const existingLabels = useMemo(() => shortcuts.map((s) => s.label), [shortcuts]);

	const saveSelectedShortcutPreference = useCallback(
		async (nextShortcutLabel: string | null): Promise<boolean> => {
			if (!currentProjectId) {
				return false;
			}
			try {
				await saveRuntimeConfig(currentProjectId, {
					selectedShortcutLabel: nextShortcutLabel,
				});
				refreshRuntimeProjectConfig();
				return true;
			} catch (error) {
				const message = toErrorMessage(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `Could not save shortcut selection: ${message}`,
						timeout: 5000,
					},
					"shortcut-selection-save-failed",
				);
				return false;
			}
		},
		[currentProjectId, refreshRuntimeProjectConfig],
	);

	const handleSelectShortcutLabel = useCallback(
		(shortcutLabel: string) => {
			if (shortcutLabel === selectedShortcutLabel) {
				return;
			}
			void saveSelectedShortcutPreference(shortcutLabel);
		},
		[saveSelectedShortcutPreference, selectedShortcutLabel],
	);

	const handleRunShortcut = useCallback(
		async (shortcutLabel: string) => {
			const shortcut = shortcuts.find((item) => item.label === shortcutLabel);
			if (!shortcut || !currentProjectId) {
				return;
			}

			if (projectScopeRef.current !== projectScope) return;
			const run = {};
			activeRunRef.current = run;
			const isCurrentRun = () => projectScopeRef.current === projectScope && activeRunRef.current === run;
			let isCurrent = isCurrentRun;
			setRunningShortcutLabel(shortcutLabel);
			try {
				if (selectedTaskId) {
					if (!shortcut.id)
						throw new Error("The saved command has no runtime ID. Reopen this project's settings.");
					setMainView("terminal");
					if (isCurrentRun()) await runTaskShortcut(shortcut.id);
					return;
				}
				// Home retains its legacy interactive-shell shortcut behavior.
				const prepared = await prepareTerminalForShortcut();
				if (!isCurrentRun()) return;
				if (prepared.isCurrent) {
					isCurrent = () => isCurrentRun() && prepared.isCurrent?.() === true;
				}
				if (!isCurrent()) return;
				if (!prepared.ok || !prepared.targetTaskId) {
					throw new Error(prepared.message ?? "Could not open terminal.");
				}
				if (!prepared.isCurrent || !prepared.targetSessionInstanceId) {
					throw new Error("Terminal scope is unavailable.");
				}
				// Capture one exact viewer. Never resolve a task-only controller again for delivery:
				// home task IDs are shared by projects and a reconnect can replace the session.
				const targetTaskId = prepared.targetTaskId;
				const terminalScope = { projectId: currentProjectId, sessionInstanceId: prepared.targetSessionInstanceId };
				const controller = getTerminalController(targetTaskId, terminalScope);
				if (!controller) throw new Error("Terminal is not connected.");
				const scopeIsCurrent = isCurrent;
				isCurrent = () => scopeIsCurrent() && getTerminalController(targetTaskId, terminalScope) === controller;
				if (!isCurrent()) return;
				const waitForLikelyPrompt = controller.waitForLikelyPrompt?.(TERMINAL_PROMPT_WAIT_TIMEOUT_MS);
				// Observe an abandoned prompt wait too if interrupt delivery fails first.
				void waitForLikelyPrompt?.catch(() => {});
				if (!isCurrent()) return;
				if (prepared.hadExistingSession && !controller.input(TERMINAL_INTERRUPT_SEQUENCE)) {
					throw new Error("Could not interrupt terminal command.");
				}
				await waitForLikelyPrompt;
				if (!isCurrent()) return;
				if (!controller.input(shortcut.command) || !controller.input("\r")) {
					throw new Error("Could not run shortcut command.");
				}
			} catch (error) {
				if (!isCurrent()) return;
				const message = toErrorMessage(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `Could not run shortcut "${shortcut.label}": ${message}`,
						timeout: 6000,
					},
					`shortcut-run-failed:${shortcut.label}`,
				);
			} finally {
				if (activeRunRef.current === run) {
					activeRunRef.current = null;
					setRunningShortcutLabel(null);
				}
			}
		},
		[
			currentProjectId,
			prepareTerminalForShortcut,
			projectScope,
			runTaskShortcut,
			selectedTaskId,
			setMainView,
			shortcuts,
		],
	);

	const handleCreateShortcut = useCallback(
		async (shortcut: RuntimeProjectShortcut): Promise<{ ok: boolean; message?: string }> => {
			if (!currentProjectId) {
				return { ok: false, message: "Select a project first." };
			}
			const validated = validateNewShortcut(shortcut.command, shortcut.label, existingLabels);
			if (!validated.ok) {
				return validated;
			}
			try {
				await saveRuntimeConfig(currentProjectId, {
					shortcuts: [
						...shortcuts,
						{
							...shortcut,
							label: validated.label,
							command: validated.command,
						},
					],
					selectedShortcutLabel: validated.label,
				});
				refreshRuntimeProjectConfig();
				return { ok: true };
			} catch (error) {
				const message = toErrorMessage(error);
				showAppToast(
					{
						intent: "danger",
						icon: "error",
						message: `Could not save shortcut: ${message}`,
						timeout: 5000,
					},
					"shortcut-save-failed",
				);
				return { ok: false, message: `Could not save shortcut: ${message}` };
			}
		},
		[currentProjectId, existingLabels, refreshRuntimeProjectConfig, shortcuts],
	);

	return {
		runningShortcutLabel,
		handleSelectShortcutLabel,
		handleRunShortcut,
		handleCreateShortcut,
	};
}
