import type { Dispatch, SetStateAction } from "react";
import { useCallback, useState } from "react";
import type { RuntimeSettingsSection } from "@/components/settings";

interface UseAppDialogsInput {
	handleCancelCreateTask: () => void;
}

export interface UseAppDialogsResult {
	isSettingsOpen: boolean;
	closeSettings: () => void;
	settingsInitialSection: RuntimeSettingsSection | null;
	settingsInitialWorkProfileId: string | undefined;
	promptShortcutEditorOpen: boolean;
	setPromptShortcutEditorOpen: Dispatch<SetStateAction<boolean>>;
	handleOpenSettings: (section?: RuntimeSettingsSection, workProfileId?: string) => void;
	handleCreateDialogOpenChange: (open: boolean) => void;
}

/**
 * Manages open/close state for top-level dialogs that don't belong to a
 * specific feature hook (settings, prompt shortcut editor, task create dialog).
 */
export function useAppDialogs({ handleCancelCreateTask }: UseAppDialogsInput): UseAppDialogsResult {
	const [settingsOpening, setSettingsOpening] = useState<{
		section?: RuntimeSettingsSection;
		workProfileId?: string;
	} | null>(null);
	const [promptShortcutEditorOpen, setPromptShortcutEditorOpen] = useState(false);

	const handleOpenSettings = useCallback((section?: RuntimeSettingsSection, workProfileId?: string) => {
		// Opening another destination must not retarget the current Settings draft.
		setSettingsOpening(
			(current) => current ?? { section, workProfileId: section === "work" ? workProfileId : undefined },
		);
	}, []);
	const closeSettings = useCallback(() => setSettingsOpening(null), []);

	const handleCreateDialogOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				handleCancelCreateTask();
			}
		},
		[handleCancelCreateTask],
	);

	return {
		isSettingsOpen: settingsOpening !== null,
		closeSettings,
		settingsInitialSection: settingsOpening?.section ?? null,
		settingsInitialWorkProfileId: settingsOpening?.workProfileId,
		promptShortcutEditorOpen,
		setPromptShortcutEditorOpen,
		handleOpenSettings,
		handleCreateDialogOpenChange,
	};
}
