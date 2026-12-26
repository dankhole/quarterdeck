import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import {
	DEFAULT_PRIMARY_START_ACTION,
	normalizeStoredTaskCreateStartAction,
	type TaskCreateStartAction,
} from "@/components/task/task-create-dialog-utils";
import { resolveEffectivePrimaryStartAction, resolveTaskCreateDialogCopy } from "@/hooks/board/task-create-dialog";
import { LocalStorageKey } from "@/storage/local-storage-store";
import type { TaskImage } from "@/types";
import { useRawLocalStorageValue } from "@/utils/react-use";

interface CreateTaskOptions {
	keepDialogOpen?: boolean;
}

interface UseTaskCreateDialogInput {
	open: boolean;
	canSubmit?: boolean;
	onPromptChange: (value: string) => void;
	onImagesChange: Dispatch<SetStateAction<TaskImage[]>>;
	onCreateAndStart?: (options?: CreateTaskOptions) => string | null | Promise<string | null>;
	onCreateStartAndOpen?: (options?: CreateTaskOptions) => string | null | Promise<string | null>;
}

interface UseTaskCreateDialogResult {
	createMore: boolean;
	setCreateMore: Dispatch<SetStateAction<boolean>>;
	composerResetKey: number;
	primaryStartAction: TaskCreateStartAction;
	primaryStartLabel: string;
	primaryStartIncludesShift: boolean;
	secondaryStartAction: TaskCreateStartAction;
	secondaryStartLabel: string;
	secondaryStartIncludesShift: boolean;
	handleRunSingleStartAction: (action: TaskCreateStartAction) => void;
}

export function useTaskCreateDialog({
	open,
	canSubmit = true,
	onPromptChange,
	onImagesChange,
	onCreateAndStart,
	onCreateStartAndOpen,
}: UseTaskCreateDialogInput): UseTaskCreateDialogResult {
	const [createMore, setCreateMore] = useState(false);
	const [composerResetKey, setComposerResetKey] = useState(0);
	const [storedPrimaryStartAction, setStoredPrimaryStartAction] = useRawLocalStorageValue<TaskCreateStartAction>(
		LocalStorageKey.TaskCreatePrimaryStartAction,
		DEFAULT_PRIMARY_START_ACTION,
		normalizeStoredTaskCreateStartAction,
	);

	const primaryStartAction = resolveEffectivePrimaryStartAction(storedPrimaryStartAction, !!onCreateStartAndOpen);
	const dialogCopy = resolveTaskCreateDialogCopy(primaryStartAction);

	useEffect(() => {
		if (!open) {
			setCreateMore(false);
			setComposerResetKey(0);
		}
	}, [open]);

	const handleRunSingleStartAction = useCallback(
		async (action: TaskCreateStartAction) => {
			if (!canSubmit) return;
			const start = action === "start_and_open" ? onCreateStartAndOpen : onCreateAndStart;
			if (!start) return;
			setStoredPrimaryStartAction(action);
			const created = await start({ keepDialogOpen: createMore });
			if (createMore && created) {
				onPromptChange("");
				onImagesChange([]);
				setComposerResetKey((current) => current + 1);
			}
		},
		[
			canSubmit,
			createMore,
			onCreateStartAndOpen,
			onCreateAndStart,
			onImagesChange,
			onPromptChange,
			setStoredPrimaryStartAction,
		],
	);

	useHotkeys(
		"mod+enter, mod+shift+enter",
		(event) => {
			if (event.altKey) return;
			void handleRunSingleStartAction(event.shiftKey ? "start_and_open" : "start");
		},
		{
			enabled: open,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			ignoreEventWhen: (event) => {
				if (!event.defaultPrevented) return false;
				const tag = (event.target as HTMLElement).tagName?.toLowerCase();
				return tag === "textarea" || tag === "input";
			},
			preventDefault: true,
		},
		[open, handleRunSingleStartAction],
	);

	return {
		createMore,
		setCreateMore,
		composerResetKey,
		primaryStartAction,
		primaryStartLabel: dialogCopy.primaryStartLabel,
		primaryStartIncludesShift: dialogCopy.primaryStartIncludesShift,
		secondaryStartAction: dialogCopy.secondaryStartAction,
		secondaryStartLabel: dialogCopy.secondaryStartLabel,
		secondaryStartIncludesShift: dialogCopy.secondaryStartIncludesShift,
		handleRunSingleStartAction,
	};
}
